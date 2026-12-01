"""Portfolio dividend income from the ledger.

Income is built per ex-date, not from today's share count: each dividend is
multiplied by the units the book held just before its ex-date (replayed from the
ledger journal). Sources, per symbol:

* ``manual``   rows recorded by the user (amount per share, ex-date, optional shares);
  a manual row replaces provider history for the same symbol and ex-date.
* ``yfinance`` free, keyless Yahoo dividend history. A successful fetch is cached in
  the local dividends table; when Yahoo is down the cached rows are used and the
  symbol is reported as ``cached`` with its fetch time. A symbol with neither a live
  fetch nor a cache is ``unavailable`` and makes the totals partial. It is never
  counted as zero.

Figures are summed in each instrument's recorded trading currency. The ledger has no
currency column and nothing is converted, so this is stated in the report basis.
"""

from __future__ import annotations

import math
from datetime import date, datetime, timedelta, timezone
from typing import Any, Iterable

from showme.engine.services import ledger as L

TTM_DAYS = 365
MONTHS = 12
_EPS = 1e-9
_MAX_EVENTS = 200
_COVERED = ("live", "cached")


def _valid_day(text: Any) -> str | None:
    if text is None:
        return None
    try:
        return date.fromisoformat(str(text).strip()[:10]).isoformat()
    except ValueError:
        return None


def _finite_positive(value: Any) -> float | None:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) and number > 0 else None


def build_income(
    *,
    now: datetime,
    state: L.Replay,
    manual_rows: Iterable[dict[str, Any]],
    provider: dict[str, dict[str, Any]],
    quotes: dict[str, float | None],
) -> dict[str, Any]:
    """Assemble the portfolio income report.

    ``provider[symbol]`` is ``{"status": live|cached|unavailable, "rows": [{"date", "amount"}],
    "fetched_at": int|None, "reason": str|None}``. ``quotes[symbol]`` is the last price or None.
    """
    now = now.astimezone(timezone.utc)
    today = now.date()
    ttm_start = today - timedelta(days=TTM_DAYS)
    manual = [r for r in manual_rows if r.get("source") == "manual"]

    qty_by_sym: dict[str, float] = {}
    cost_by_sym: dict[str, float] = {}
    lot_symbols: set[str] = set()
    for lot in state.lots.values():
        sym = lot["symbol"]
        lot_symbols.add(sym)
        remaining = lot["quantity"] - lot["closed_qty"]
        if remaining > _EPS:
            qty_by_sym[sym] = qty_by_sym.get(sym, 0.0) + remaining
            cost_by_sym[sym] = cost_by_sym.get(sym, 0.0) + remaining * lot["price"]
    manual_symbols = {r["symbol"] for r in manual}
    symbols = sorted(lot_symbols | manual_symbols)

    events: list[dict[str, Any]] = []
    by_symbol: list[dict[str, Any]] = []
    missing: list[str] = []
    stale: list[str] = []
    covered: set[str] = set()
    for sym in symbols:
        info = provider.get(sym) or {"status": "unavailable", "rows": [], "reason": "no history requested"}
        status = info.get("status", "unavailable")
        if status not in _COVERED:
            missing.append(sym)
        if status == "cached":
            stale.append(sym)
        if status in _COVERED:
            covered.add(sym)
        sym_events: list[dict[str, Any]] = []
        manual_days: set[str] = set()
        for row in manual:
            if row["symbol"] != sym:
                continue
            day = _valid_day(row["ex_date"])
            if day is None:
                continue
            manual_days.add(day)
            ts = L.parse_trade_date(day, name="ex_date", allow_future=True)
            shares = row["shares"] if row.get("shares") is not None else L.held_at(state, sym, ts)
            sym_events.append(_event(sym, day, row["amount_per_share"], shares, "manual"))
        if status in _COVERED:
            for row in info.get("rows") or []:
                day = _valid_day(row.get("date"))
                amount = _finite_positive(row.get("amount"))
                if day is None or amount is None or day in manual_days:
                    continue
                ts = L.parse_trade_date(day, name="ex_date", allow_future=True)
                # Provider amounts are split-adjusted to the share basis of today, so the units
                # held before the ex-date are restated by every later split of the symbol.
                shares = L.held_at(state, sym, ts) * _later_split_factor(state, sym, ts)
                source = "cached" if status == "cached" else "yfinance"
                sym_events.append(_event(sym, day, amount, shares, source))
        sym_events = [e for e in sym_events if e["shares"] > _EPS]
        events.extend(sym_events)
        ttm_here = [e for e in sym_events if ttm_start <= date.fromisoformat(e["ex_date"]) <= today]
        by_symbol.append({
            "symbol": sym,
            "status": status,
            "reason": info.get("reason"),
            "fetched_at": _iso(info.get("fetched_at")),
            "shares_now": qty_by_sym.get(sym, 0.0),
            "cost_basis": cost_by_sym.get(sym),
            "ttm_income": sum(e["income"] for e in ttm_here) if status in _COVERED else None,
            "payments_ttm": len(ttm_here),
            "sources": sorted({e["source"] for e in sym_events}),
        })

    ttm_events = [e for e in events if ttm_start <= date.fromisoformat(e["ex_date"]) <= today]
    covered_events = [e for e in ttm_events if e["symbol"] in covered]
    ttm_income = sum(e["income"] for e in covered_events) if covered else None

    month_keys = _month_keys(today)
    monthly = []
    for key in month_keys:
        in_month = [e for e in events if e["ex_date"][:7] == key and e["symbol"] in covered]
        monthly.append({
            "month": key,
            "income": sum(e["income"] for e in in_month) if covered else None,
            "payments": len(in_month),
        })

    held_covered = sorted(s for s in covered if qty_by_sym.get(s, 0.0) > _EPS)
    income_held = sum(e["income"] for e in covered_events if e["symbol"] in held_covered)
    cost_held = sum(cost_by_sym.get(s, 0.0) for s in held_covered)
    mv_symbols = [s for s in held_covered if _finite_positive(quotes.get(s)) is not None]
    mv_total = sum(qty_by_sym[s] * float(quotes[s]) for s in mv_symbols)
    income_mv = sum(e["income"] for e in covered_events if e["symbol"] in mv_symbols)
    yield_on_cost = (income_held / cost_held * 100.0) if cost_held > 0 and held_covered else None
    yield_on_market = (income_mv / mv_total * 100.0) if mv_total > 0 and mv_symbols else None
    market_missing = sorted(s for s in held_covered if s not in mv_symbols)

    complete = bool(symbols) and not missing
    if not symbols:
        reason = "no ledger positions or manual dividends yet; record a buy or a dividend to start"
    elif missing:
        reason = "no dividend history for " + ", ".join(missing) + "; their income is left out of the totals"
    elif stale:
        reason = "some history comes from the local cache because the live fetch failed"
    else:
        reason = None
    return {
        "as_of": now.isoformat(),
        "ttm_from": ttm_start.isoformat(),
        "ttm_to": today.isoformat(),
        "basis": (
            "Dividends per share x units held before each ex-date (replayed from the local ledger, restated for later splits when the amount comes from the provider). "
            "Manual rows win over provider history on the same ex-date."
        ),
        "currency_note": "Amounts are summed as recorded in each instrument's trading currency; no FX conversion.",
        "income_ttm": ttm_income,
        "yield_on_cost_pct": yield_on_cost,
        "yield_on_market_pct": yield_on_market,
        "yield_basis": {
            "symbols": held_covered,
            "cost_basis": cost_held if held_covered else None,
            "market_value": mv_total if mv_symbols else None,
            "market_value_missing": market_missing,
        },
        "monthly": monthly,
        "by_symbol": by_symbol,
        "events": sorted(ttm_events, key=lambda e: (e["ex_date"], e["symbol"]), reverse=True)[:_MAX_EVENTS],
        "missing_symbols": missing,
        "stale_symbols": stale,
        "complete": complete,
        "reason": reason,
        "sources": ["local_tax_lot_ledger", "manual", "yfinance"],
    }


def _later_split_factor(state: L.Replay, sym: str, ts: int) -> float:
    """Product of the ratios of every split of ``sym`` strictly after ``ts`` (1.0 when none)."""
    factor = 1.0
    for split_sym, when, ratio in state.splits:
        if split_sym == sym and when > ts:
            factor *= ratio
    return factor


def _event(sym: str, day: str, amount: float, shares: float, source: str) -> dict[str, Any]:
    amount = float(amount)
    shares = float(shares)
    return {
        "symbol": sym,
        "ex_date": day,
        "amount_per_share": amount,
        "shares": shares,
        "income": amount * shares,
        "source": source,
    }


def _month_keys(today: date) -> list[str]:
    keys = []
    year, month = today.year, today.month
    for _ in range(MONTHS):
        keys.append(f"{year:04d}-{month:02d}")
        month -= 1
        if month == 0:
            month = 12
            year -= 1
    return list(reversed(keys))


def _iso(ts: Any) -> str | None:
    if ts is None:
        return None
    try:
        return datetime.fromtimestamp(int(ts), timezone.utc).isoformat()
    except (TypeError, ValueError, OverflowError, OSError):
        return None
