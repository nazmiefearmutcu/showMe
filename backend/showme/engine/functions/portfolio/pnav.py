"""PNAV - Portfolio NAV & Returns.

Builds a daily NAV from the local tax-lot ledger (buys in ``lots``, sells in
``realized``), prices it with free daily closes from the yfinance adapter, and
returns the cash-flow-adjusted TWR, benchmark comparison, drawdowns, rolling
risk, return distribution, relative risk, ratios, a labelled Monte Carlo
simulation and the holdings correlation matrix. Math lives in pnav_math.py.

No history is invented: missing prices become gaps and are listed by date and
symbol. Provider or ledger problems come back as explicit statuses.
"""

from __future__ import annotations

import asyncio
import math
import re
from datetime import datetime, timedelta, timezone
from typing import Any

import pandas as pd

from showme.engine.core.base_data_source import DataKind, DataRequest
from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.functions.portfolio import pnav_math as m

DEFAULT_BENCHMARK = "SPY"
_SYMBOL_RE = re.compile(r"^[A-Z0-9.^=\-]{1,16}$")
_ISO_CODE = re.compile(r"^[A-Z]{3}$")
LEDGER_SOURCE = "local_tax_lot_ledger"
PRICE_SOURCE = "yfinance"


def _ledger_path():
    from showme.app_paths import runtime_path

    return runtime_path("tax_lots.sqlite")


def _benchmark(raw: Any) -> str:
    text = str(raw or "").strip().upper()
    if not text:
        return DEFAULT_BENCHMARK
    return text if _SYMBOL_RE.match(text) else DEFAULT_BENCHMARK


def _bounded_int(raw: Any, default: int, lo: int, hi: int) -> int:
    try:
        value = int(raw)
    except (TypeError, ValueError):
        return default
    return max(lo, min(hi, value))


def _normalize_close(df: pd.DataFrame) -> pd.Series:
    """Daily close series: tz-naive, one bar per calendar date (last bar wins)."""
    if df is None or df.empty or "close" not in df.columns:
        return pd.Series(dtype=float)
    close = df["close"].astype(float).copy()
    idx = pd.to_datetime(close.index, errors="coerce")
    try:
        idx = idx.tz_convert(None)  # type: ignore[union-attr]
    except (AttributeError, TypeError):
        try:
            idx = idx.tz_localize(None)  # type: ignore[union-attr]
        except (AttributeError, TypeError):
            pass
    close.index = pd.DatetimeIndex(idx).normalize()
    close = close[~close.index.isna()]
    close = close[~close.index.duplicated(keep="last")]
    return close.sort_index()


def _timeout(raw: Any) -> float:
    try:
        value = float(raw) if raw not in (None, "") else 8.0
    except (TypeError, ValueError):
        value = 8.0
    if not math.isfinite(value):
        value = 8.0
    return max(1.0, min(value, 12.0))


def _status_result(status: str, reason: str, benchmark: str, as_of: str, sources: list[str]) -> FunctionResult:
    return FunctionResult(
        code="PNAV",
        instrument=None,
        data={
            "status": status,
            "reason": reason,
            "as_of": as_of,
            "benchmark": benchmark,
            "gaps": {"dates": [], "gap_days": 0, "missing_symbols": [], "unreturned_days": 0},
            "warnings": [],
        },
        metadata={"data_state": status, "as_of": as_of, "benchmark": benchmark},
        sources=sources,
        warnings=[reason],
    )


@FunctionRegistry.register
class PNAVFunction(BaseFunction):
    code = "PNAV"
    name = "Portfolio NAV & Returns"
    category = "portfolio"
    description = (
        "Daily NAV and cash-flow-adjusted TWR from the local tax-lot ledger, with benchmark, "
        "drawdowns, rolling risk, relative metrics, Monte Carlo and correlation."
    )

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        as_of = datetime.now(timezone.utc).date()
        as_of_iso = as_of.isoformat()
        benchmark = _benchmark(params.get("benchmark"))
        account = str(params.get("account") or "").strip() or None
        horizon = _bounded_int(params.get("mc_horizon"), m.MC_DEFAULT_HORIZON, 21, 1260)
        seed = _bounded_int(params.get("mc_seed"), m.MC_DEFAULT_SEED, 0, 2**31 - 1)
        timeout = _timeout(params.get("yfinance_timeout"))

        trades = m.read_ledger(_ledger_path(), account=account)
        if not trades:
            return _status_result(
                "empty_ledger",
                "The tax-lot ledger has no buys or sells. Record lots with LOTS to build a NAV.",
                benchmark,
                as_of_iso,
                [LEDGER_SOURCE],
            )

        symbols = sorted({t.symbol for t in trades})
        wanted = list(dict.fromkeys(symbols + [benchmark]))
        if self.deps.yfinance is None:
            return _status_result(
                "provider_unavailable",
                "yfinance adapter is not configured; PNAV cannot price the ledger.",
                benchmark,
                as_of_iso,
                [LEDGER_SOURCE],
            )

        start = datetime.combine(min(t.day for t in trades).date(), datetime.min.time(), tzinfo=timezone.utc)
        start -= timedelta(days=7)
        results = await asyncio.gather(
            *(self._fetch_close(sym, start, timeout) for sym in wanted),
            return_exceptions=True,
        )
        closes: dict[str, pd.Series] = {}
        errors: dict[str, str] = {}
        for sym, res in zip(wanted, results):
            if isinstance(res, BaseException) or res is None or res.empty:
                errors[sym] = str(res) if isinstance(res, BaseException) else "no close history"
            else:
                closes[sym] = res

        priced = [s for s in symbols if s in closes]
        if not priced:
            # A benchmark alone cannot value the book; say so instead of reporting a short history.
            return _status_result(
                "provider_unavailable",
                "No daily closes returned by yfinance for any ledger symbol ("
                + ", ".join(symbols)
                + "), so the book cannot be valued.",
                benchmark,
                as_of_iso,
                [LEDGER_SOURCE, PRICE_SOURCE],
            )
        trade_closes = pd.DataFrame({s: closes[s] for s in priced})
        report = m.build_report(
            trades,
            trade_closes,
            closes.get(benchmark),
            benchmark=benchmark,
            as_of=as_of,
            mc_horizon=horizon,
            mc_seed=seed,
        )
        report["providers"] = {
            "yfinance": {"requested": wanted, "errors": errors},
        }
        # The ledger records no currency, so NAV is only in one currency when every priced
        # holding trades in the same ISO code (yfinance reference data). Otherwise NAV has no
        # single currency and the UI must not convert or label it as one.
        by_symbol = dict(zip(priced, await asyncio.gather(*(self._symbol_currency(s, timeout) for s in priced))))
        known = set(by_symbol.values())
        base = next(iter(known)) if len(known) == 1 and None not in known else None
        report["currency"] = {
            "base": base,
            "by_symbol": by_symbol,
            "note": (
                f"NAV and cost are in {base}, the listing currency of every priced holding. Prices are not converted."
                if base
                else "Priced holdings are in more than one currency, or a currency is unknown, so NAV and cost "
                "have no single currency and are not converted."
            ),
        }
        if "kpis" in report:
            report["kpis"]["nav_currency"] = base
        warnings = list(report.get("warnings", []))
        if benchmark in errors:
            warnings.append(f"Benchmark {benchmark} has no price history; benchmark columns are null.")
        report["warnings"] = warnings
        sources = [LEDGER_SOURCE, PRICE_SOURCE]
        return FunctionResult(
            code="PNAV",
            instrument=None,
            data=report,
            metadata={
                "data_state": report.get("status"),
                "as_of": report.get("as_of", as_of_iso),
                "benchmark": benchmark,
                "live": True,
                "data_mode": "delayed_reference",
            },
            sources=sources,
            warnings=warnings,
        )

    async def _symbol_currency(self, symbol: str, timeout: float) -> str | None:
        """ISO 4217 listing currency from yfinance reference data, or None when unknown.

        Pence quotes (yfinance "GBp") are not ISO codes and count as unknown, never as GBP.
        """
        inst = Instrument(symbol=symbol, asset_class=AssetClass.EQUITY)
        try:
            ref = await asyncio.wait_for(
                self.deps.yfinance.fetch(DataRequest(kind=DataKind.REFDATA, instrument=inst, extra={"timeout": timeout})),
                timeout=timeout + 1,
            )
        except Exception:  # noqa: BLE001 - an unknown currency is a status, not a failure
            return None
        code = getattr(ref, "currency", None)
        return code if isinstance(code, str) and _ISO_CODE.match(code) else None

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
