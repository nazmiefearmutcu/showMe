"""PMEX - Public market equivalent (PME) of the ledger against a benchmark index.

Builds dated cash flows from the local tax-lot ledger (buys are contributions,
sells are distributions, both at ledger prices), values the still-open book at
its latest yfinance close as the terminal NAV, pulls the benchmark's daily
closes from the same yfinance adapter PNAV uses, and hands the flows to the
Kaplan-Schoar PME and direct-alpha maths in ``showme.analytical.pme``.

Honesty rules: a missing close never becomes a zero NAV (the report names the
unpriced symbol and returns no PME), no flow is invented, and the timing
convention is always stated. The ledger holds no dividends or fees, so the
flows are price-only and the report says so.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from typing import Any

import pandas as pd

from showme.analytical import pme as pme_math
from showme.engine.core.base_data_source import DataKind, DataRequest
from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.functions.portfolio import pnav_math as m
from showme.engine.functions.portfolio.pnav import (
    LEDGER_SOURCE,
    PRICE_SOURCE,
    _benchmark,
    _ledger_path,
    _normalize_close,
    _timeout,
)

METHOD_NOTE = (
    "Kaplan-Schoar PME: the ratio of distributions to contributions, each flow compounded to the end "
    "date at the benchmark index (PME above 1 means the book beat the index). Direct alpha (Gredil, "
    "Griffiths and Stucke): the constant annual excess return over the index that nets the flows to zero. "
    "Contributions are ledger buys at trade price, distributions are ledger sells at sale price, and the "
    "terminal NAV is the open book at its latest close. Each flow is valued at the benchmark close on or "
    "before its date."
)
TIMING_WARNING = (
    "Cash-flow timing: ledger trades carry a calendar day only (no time of day), so each flow is valued at "
    "the benchmark close on or before that day; the terminal NAV is treated as a distribution on the end date."
)
PRICE_ONLY_WARNING = (
    "The ledger records no dividends, fees or cash deposits; flows are price-only, so PME understates "
    "any income the holdings paid."
)
STALE_CLOSE_DAYS = 5
MAX_FLOWS_RETURNED = 200
HISTORY_PAD_DAYS = 10


def _flows_from_trades(trades: list[m.Trade]) -> list[dict[str, Any]]:
    """Investor-side flows: a buy is a negative flow (contribution), a sell a positive one."""
    flows: list[dict[str, Any]] = []
    for t in trades:
        amount = -float(t.flow)
        if amount == 0.0:
            continue
        flows.append({
            "day": pd.Timestamp(t.day).date(),
            "amount": amount,
            "kind": "contribution" if amount < 0 else "distribution",
            "symbol": t.symbol,
            "account": t.account,
        })
    return flows


def _held_quantities(trades: list[m.Trade]) -> dict[str, float]:
    held: dict[str, float] = {}
    for t in trades:
        held[t.symbol] = held.get(t.symbol, 0.0) + float(t.qty)
    return {sym: qty for sym, qty in held.items() if abs(qty) > 1e-9}


def _report(
    status: str,
    reason: str | None,
    *,
    as_of: str,
    benchmark: str,
    warnings: list[str],
    **extra: Any,
) -> dict[str, Any]:
    out: dict[str, Any] = {
        "status": status,
        "as_of": as_of,
        "benchmark": benchmark,
        "pme": None,
        "direct_alpha": None,
        "contributions": None,
        "distributions": None,
        "nav_end": None,
        "method": METHOD_NOTE,
        "warnings": list(warnings),
        "cash_flows": [],
    }
    if reason is not None:
        out["reason"] = reason
    out.update(extra)
    return out


def _result(report: dict[str, Any], sources: list[str], benchmark: str) -> FunctionResult:
    status = str(report.get("status"))
    notes = list(report.get("warnings", []))
    reason = report.get("reason")
    if reason and reason not in notes:
        notes.insert(0, str(reason))
    report["warnings"] = notes
    return FunctionResult(
        code="PMEX",
        instrument=None,
        data=report,
        metadata={
            "data_state": status,
            "as_of": report.get("as_of"),
            "benchmark": benchmark,
            "live": status in ("ok", "partial", "unavailable"),
            "data_mode": "delayed_reference",
        },
        sources=sources,
        warnings=notes,
    )


@FunctionRegistry.register
class PMEXFunction(BaseFunction):
    code = "PMEX"
    name = "Public Market Equivalent"
    category = "portfolio"
    description = (
        "Kaplan-Schoar PME and direct alpha of the tax-lot ledger's dated cash flows against a benchmark index."
    )

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        as_of_iso = datetime.now(timezone.utc).date().isoformat()
        benchmark = _benchmark(params.get("benchmark"))
        account = str(params.get("account") or "").strip() or None
        timeout = _timeout(params.get("yfinance_timeout"))
        ledger_sources = [LEDGER_SOURCE]

        trades = m.read_ledger(_ledger_path(), account=account)
        if not trades:
            return _result(_report(
                "empty_ledger",
                "The tax-lot ledger has no buys or sells, so there are no cash flows to test against an index.",
                as_of=as_of_iso, benchmark=benchmark, warnings=[],
            ), ledger_sources, benchmark)

        flows = _flows_from_trades(trades)
        contributions = sum(-f["amount"] for f in flows if f["amount"] < 0)
        distributions = sum(f["amount"] for f in flows if f["amount"] > 0)
        if contributions <= 0:
            return _result(_report(
                "no_contributions",
                "The ledger has no buys, so PME needs a contribution to measure against an index. "
                "Record the purchases in LOTS first.",
                as_of=as_of_iso, benchmark=benchmark, warnings=[],
            ), ledger_sources, benchmark)

        held = _held_quantities(trades)
        wanted = list(dict.fromkeys([*sorted(held), benchmark]))
        sources = [LEDGER_SOURCE, PRICE_SOURCE]
        if self.deps.yfinance is None:
            return _result(_report(
                "provider_unavailable",
                "yfinance adapter is not configured; PMEX cannot value the index or the open book.",
                as_of=as_of_iso, benchmark=benchmark, warnings=[],
                contributions=contributions, distributions=distributions,
            ), sources, benchmark)

        start = datetime.combine(min(t.day for t in trades).date(), datetime.min.time(), tzinfo=timezone.utc)
        start -= timedelta(days=HISTORY_PAD_DAYS)
        results = await asyncio.gather(
            *(self._fetch_close(sym, start, timeout) for sym in wanted),
            return_exceptions=True,
        )
        closes: dict[str, pd.Series] = {}
        errors: dict[str, str] = {}
        for sym, res in zip(wanted, results):
            if isinstance(res, BaseException):
                errors[sym] = str(res) or type(res).__name__
            elif res is None or res.empty:
                errors[sym] = "no close history"
            else:
                closes[sym] = res
        providers = {"yfinance": {"requested": wanted, "errors": errors}}
        common = {
            "as_of": as_of_iso,
            "benchmark": benchmark,
            "warnings": [],
            "providers": providers,
            "contributions": contributions,
            "distributions": distributions,
        }

        index = closes.get(benchmark)
        if index is None:
            return _result(_report(
                "provider_unavailable",
                f"No daily closes returned by yfinance for benchmark {benchmark}, so the flows cannot be valued.",
                **common,
            ), sources, benchmark)

        unpriced = [sym for sym in held if sym not in closes]
        if unpriced:
            return _result(_report(
                "unpriced_holdings",
                "No daily close for held symbol(s) " + ", ".join(unpriced)
                + ", so the terminal NAV cannot be valued. PME is not computed rather than treating those "
                "holdings as zero.",
                **common,
            ), sources, benchmark)

        index_clean = index.dropna()
        index_last = pd.Timestamp(index_clean.index[-1])
        last_prices: dict[str, tuple[pd.Timestamp, float]] = {}
        for sym in held:
            series = closes[sym].dropna()
            last_prices[sym] = (pd.Timestamp(series.index[-1]), float(series.iloc[-1]))
        priced_through = max(ts for ts, _ in last_prices.values())
        latest_flow = pd.Timestamp(max(f["day"] for f in flows))
        end_ts = max(index_last, priced_through, latest_flow)
        end_day = end_ts.date()

        warnings: list[str] = [TIMING_WARNING, PRICE_ONLY_WARNING]
        stale = sorted(sym for sym, (ts, _) in last_prices.items() if (end_ts - ts).days > STALE_CLOSE_DAYS)
        if stale:
            warnings.append(
                f"Latest close is more than {STALE_CLOSE_DAYS} days before the end date for "
                f"{', '.join(stale)}; the terminal NAV uses that last close."
            )
        if index_last < end_ts:
            warnings.append(
                f"Benchmark history ends {index_last.date().isoformat()}, before the latest flow or price; "
                "flows after that date are valued at the last benchmark close."
            )
        nav_end = sum(qty * last_prices[sym][1] for sym, qty in held.items())
        if nav_end < 0:
            warnings.append("Open book has a negative market value (short positions); PME is not meaningful.")

        try:
            result = pme_math.compute_pme(
                [(f["day"], f["amount"]) for f in flows],
                index_clean,
                end_day=end_day,
                nav_end=max(nav_end, 0.0),
            )
        except pme_math.PmeInputError as exc:
            return _result(_report(
                "insufficient_cash_flows",
                str(exc),
                **{**common, "as_of": end_day.isoformat(), "warnings": warnings},
            ), sources, benchmark)

        # The timing convention is already stated once above; compute_pme repeats it in its own words.
        warnings.extend(
            w for w in result.warnings
            if w not in warnings and not w.startswith("Cash-flow timing:")
        )
        if result.pme is None:
            status = "unavailable"
        elif result.unvalued_flows or result.direct_alpha is None:
            status = "partial"
        else:
            status = "ok"
        sorted_flows = sorted(flows, key=lambda row: row["day"])
        if len(sorted_flows) > MAX_FLOWS_RETURNED:
            warnings.append(f"Only the first {MAX_FLOWS_RETURNED} of {len(sorted_flows)} cash flows are listed.")
        cash_flows = [
            {
                "date": f["day"].isoformat(),
                "amount": f["amount"],
                "kind": f["kind"],
                "symbol": f["symbol"],
                "account": f["account"],
            }
            for f in sorted_flows[:MAX_FLOWS_RETURNED]
        ]
        report = _report(
            status,
            None if result.pme is not None else "PME is unavailable for this ledger and benchmark.",
            as_of=end_day.isoformat(),
            benchmark=benchmark,
            warnings=warnings,
            pme=result.pme,
            direct_alpha=result.direct_alpha,
            contributions=result.contributions,
            distributions=result.distributions,
            nav_end=nav_end,
            index_as_of=index_last.date().isoformat(),
            flows={
                # Ledger flows only: the terminal NAV is shown separately as nav_end.
                "total": len(flows),
                "unvalued": result.unvalued_flows,
                "contributions": sum(1 for f in flows if f["amount"] < 0),
                "distributions": sum(1 for f in flows if f["amount"] > 0),
            },
            cash_flows=cash_flows,
            holdings={
                sym: {
                    "quantity": qty,
                    "last_close": last_prices[sym][1],
                    "last_close_date": last_prices[sym][0].date().isoformat(),
                }
                for sym, qty in held.items()
            },
            providers=providers,
        )
        return _result(report, sources, benchmark)

    async def _fetch_close(self, symbol: str, start: datetime, timeout: float) -> pd.Series:
        inst = Instrument(symbol=symbol, asset_class=AssetClass.EQUITY)
        frame = await asyncio.wait_for(
            self.deps.yfinance.fetch(
                DataRequest(
                    kind=DataKind.OHLCV,
                    instrument=inst,
                    start=start,
                    interval="1d",
                    extra={"timeout": timeout},
                )
            ),
            timeout=timeout + 1,
        )
        return _normalize_close(frame)


__all__ = ["PMEXFunction"]
