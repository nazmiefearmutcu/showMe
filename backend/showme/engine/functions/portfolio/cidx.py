"""CIDX - Custom Index.

Builds a base-100 index from a user symbol list with one of ten weighting
methods and a rebalance schedule. Closes come from the yfinance adapter; market
capitalisation and float shares come from its reference data; fundamental
weights come only from values the user supplies. Math lives in
showme.analytical.custom_index.

Every unavailable input is reported by name. A method is never silently
replaced, except momentum with no positive score, which is logged per
rebalance as an equal-weight fallback.
"""

from __future__ import annotations

import asyncio
import json
import math
import re
from datetime import datetime, timedelta, timezone
from typing import Any

import pandas as pd

from showme.analytical import custom_index as ci
from showme.engine.core.base_data_source import DataKind, DataRequest
from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import AssetClass, Instrument

PRICE_SOURCE = "yfinance"
MAX_SYMBOLS = 40
MIN_SYMBOLS = 2
DEFAULT_YEARS = 3
MAX_YEARS = 10
_SYMBOL_RE = re.compile(r"^[A-Z0-9.^=\-]{1,16}$")
_DEFAULT_BENCH = "SPY"
_METHODOLOGY = (
    "CIDX values a base-100 index from daily closes. Weights come from the chosen method at each "
    "rebalance date, using only prices up to that date. Market-cap and float-adjusted weights use the "
    "current reference snapshot at every rebalance (no point-in-time share history). Fundamental weights "
    "use only user-supplied values. Dates with a missing close for any constituent are dropped, not filled. "
    "Closes are back-adjusted for splits where the feed reports them; dividends are not reinvested (price return)."
)


def _parse_symbols(raw: Any) -> list[str]:
    if raw is None:
        return []
    text = ",".join(raw) if isinstance(raw, (list, tuple)) else str(raw)
    seen: list[str] = []
    for token in re.split(r"[\s,;]+", text.strip().upper()):
        if token and token not in seen:
            seen.append(token)
    return seen


def _years(raw: Any) -> int:
    try:
        value = int(raw)
    except (TypeError, ValueError):
        return DEFAULT_YEARS
    return max(1, min(MAX_YEARS, value))


def _fundamentals(raw: Any) -> dict[str, float | None] | None:
    if raw in (None, ""):
        return None
    try:
        parsed = raw if isinstance(raw, dict) else json.loads(str(raw))
    except json.JSONDecodeError:
        raise ValueError("'fundamentals' must be a JSON object mapping symbol to a positive value.") from None
    if not isinstance(parsed, dict):
        raise ValueError("'fundamentals' must be a JSON object mapping symbol to a positive value.")
    out: dict[str, float | None] = {}
    for k, v in parsed.items():
        try:
            f = float(v)
            out[str(k).strip().upper()] = f if math.isfinite(f) else None
        except (TypeError, ValueError):
            out[str(k).strip().upper()] = None
    return out


def _iso_points(series: pd.Series) -> list[dict[str, Any]]:
    return [{"date": ts.date().isoformat(), "value": float(v)} for ts, v in series.items() if pd.notna(v)]


def _status(status: str, reason: str, as_of: str, extra: dict[str, Any] | None = None) -> FunctionResult:
    data: dict[str, Any] = {
        "status": status,
        "reason": reason,
        "as_of": as_of,
        "level": [],
        "benchmark_level": None,
        "constituents": [],
        "rebalances": [],
        "metrics": ci.index_metrics(pd.Series(dtype=float)),
        "gaps": {"dropped_dates": [], "dropped_count": 0},
        "warnings": [reason],
        "methodology": _METHODOLOGY,
    }
    if extra:
        data.update(extra)
    return FunctionResult(
        code="CIDX",
        instrument=None,
        data=data,
        metadata={"data_state": status, "as_of": as_of, "live": True, "data_mode": "delayed_reference"},
        sources=[PRICE_SOURCE],
        warnings=[reason],
    )


@FunctionRegistry.register
class CIDXFunction(BaseFunction):
    code = "CIDX"
    name = "Custom Index"
    category = "portfolio"
    asset_classes = (AssetClass.EQUITY, AssetClass.ETF, AssetClass.INDEX)
    description = (
        "Custom index from a symbol list: ten weighting methods (equal, price, market cap, float-adjusted, "
        "capped market cap, inverse vol, minimum variance, risk parity, fundamental, momentum), a monthly, "
        "quarterly or annual rebalance, base-100 level versus a benchmark, constituents and CSV-ready series."
    )

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        as_of = datetime.now(timezone.utc).date().isoformat()
        method = str(params.get("method") or "equal").strip().lower()
        frequency = str(params.get("rebalance") or "quarterly").strip().lower()
        benchmark = str(params.get("benchmark") or _DEFAULT_BENCH).strip().upper()
        if not _SYMBOL_RE.match(benchmark):
            benchmark = _DEFAULT_BENCH
        symbols = _parse_symbols(params.get("symbols"))
        if method not in ci.METHODS:
            return _status("input_error", f"method must be one of {', '.join(ci.METHODS)}.", as_of)
        if frequency not in ci.REBALANCES:
            return _status("input_error", f"rebalance must be one of {', '.join(ci.REBALANCES)}.", as_of)
        if not (MIN_SYMBOLS <= len(symbols) <= MAX_SYMBOLS):
            return _status("input_error", f"enter between {MIN_SYMBOLS} and {MAX_SYMBOLS} symbols.", as_of)
        bad = [s for s in symbols if not _SYMBOL_RE.match(s)]
        if bad:
            return _status("input_error", f"invalid symbol(s): {', '.join(bad)}.", as_of)
        try:
            cap = float(params.get("cap")) if params.get("cap") not in (None, "") else ci.DEFAULT_CAP
            fundamentals = _fundamentals(params.get("fundamentals")) if method == "fundamental" else None
        except (TypeError, ValueError) as exc:
            return _status("input_error", str(exc), as_of)
        if not (0.0 < cap <= 1.0):
            return _status("input_error", "cap must be between 0 and 1.", as_of)
        if method == "fundamental" and not fundamentals:
            return _status(
                "method_unavailable",
                "No fundamental values (revenue or earnings) were supplied. Enter positive values per symbol.",
                as_of,
                {"method": method, "method_label": ci.METHOD_LABELS[method]},
            )

        years = _years(params.get("years"))
        start = datetime.now(timezone.utc) - timedelta(days=int(years * 365.25) + 10)
        timeout = 8.0
        if self.deps.yfinance is None:
            return _status("provider_unavailable", "yfinance adapter is not configured; CIDX cannot price constituents.", as_of)

        wanted = list(dict.fromkeys(symbols + [benchmark]))
        closes_res = await asyncio.gather(*(self._fetch_close(s, start, timeout) for s in wanted), return_exceptions=True)
        closes: dict[str, pd.Series] = {}
        errors: dict[str, str] = {}
        for sym, res in zip(wanted, closes_res):
            if isinstance(res, BaseException) or res is None or res.empty:
                errors[sym] = str(res) if isinstance(res, BaseException) else "no close history"
            else:
                closes[sym] = res
        missing_constituents = [s for s in symbols if s not in closes]
        if missing_constituents:
            return _status(
                "provider_unavailable",
                "No daily closes returned for " + ", ".join(missing_constituents) + "; the index needs every constituent.",
                as_of,
                {"providers": {"yfinance": {"requested": wanted, "errors": errors}}},
            )

        refdata: dict[str, dict[str, float | None]] = {}
        if method in ci.STATIC_REFERENCE_METHODS:
            ref_res = await asyncio.gather(*(self._fetch_ref(s, timeout) for s in symbols), return_exceptions=True)
            for sym, res in zip(symbols, ref_res):
                refdata[sym] = res if isinstance(res, dict) else {"market_cap": None, "shares_float": None}

        prices = pd.DataFrame({s: closes[s] for s in symbols})
        unadjusted = [s for s in symbols if not closes[s].attrs.get("split_adjusted", False)]
        build = await asyncio.to_thread(
            ci.build_index,
            prices,
            method=method,
            frequency=frequency,
            cap=cap,
            market_caps={s: refdata.get(s, {}).get("market_cap") for s in symbols} if refdata else None,
            float_shares={s: refdata.get(s, {}).get("shares_float") for s in symbols} if refdata else None,
            fundamentals=fundamentals,
        )
        extra = {
            "method": method,
            "method_label": ci.METHOD_LABELS[method],
            "rebalance": frequency,
            "benchmark": benchmark,
            "symbols": symbols,
            "providers": {"yfinance": {"requested": wanted, "errors": errors}},
        }
        if build.status != "ok":
            return _status(build.status, build.reason or "index could not be built", as_of,
                           {**extra, "rebalances": build.rebalances, "gaps": {"dropped_dates": build.dropped_dates[:50], "dropped_count": len(build.dropped_dates)}})

        # Benchmark on the index's own dates, rebased to the index base; no fill across gaps.
        bench_rebased: pd.Series | None = None
        bench_series = closes.get(benchmark)
        if bench_series is not None:
            on_dates = bench_series.reindex(build.level.index).dropna()
            if len(on_dates) >= 2:
                # Anchor on the first date both series share, so the two lines start at the same level there.
                anchor = on_dates.index[0]
                bench_rebased = on_dates / float(on_dates.iloc[0]) * float(build.level.loc[anchor])
        metrics = ci.index_metrics(build.level, bench_rebased)

        constituents = []
        last_day = build.holdings["date"].max() if not build.holdings.empty else None
        if last_day is not None:
            latest = build.holdings[build.holdings["date"] == last_day]
            for _, row in latest.iterrows():
                sym = row["symbol"]
                constituents.append({
                    "symbol": sym,
                    "weight": float(row["weight"]),
                    "price": float(row["price"]),
                    "shares": float(row["shares"]),
                    "market_cap": refdata.get(sym, {}).get("market_cap"),
                    "shares_float": refdata.get(sym, {}).get("shares_float"),
                })
            constituents.sort(key=lambda c: c["weight"], reverse=True)

        warnings: list[str] = []
        if method in ci.STATIC_REFERENCE_METHODS:
            warnings.append("Market-cap or float weights use the current reference snapshot at every rebalance.")
        fallbacks = [r for r in build.rebalances if r.get("fallback")]
        if fallbacks:
            warnings.append(f"{len(fallbacks)} rebalance(s) used the equal-weight fallback (no positive momentum).")
        waiting = [r for r in build.rebalances if r.get("status") == "waiting_for_history"]
        if waiting:
            warnings.append(f"Index starts after {len(waiting)} rebalance date(s) without enough history.")
        if benchmark in errors:
            warnings.append(f"Benchmark {benchmark} has no price history; benchmark columns are null.")
        if build.dropped_dates:
            warnings.append(f"{len(build.dropped_dates)} date(s) dropped where a constituent had no close.")
        if unadjusted:
            warnings.append(
                "Closes not split-adjusted (no split actions from the price feed) for "
                + ", ".join(unadjusted) + "; a split may show as a fall."
            )
        warnings.append("Price return index: dividends are not reinvested.")
        # The as-of date of a price panel is the last close used, not the moment the request ran.
        last_close = build.level.index[-1].date().isoformat()

        data: dict[str, Any] = {
            **extra,
            "status": "ok",
            "reason": None,
            "as_of": last_close,
            "computed_on": as_of,
            "level": _iso_points(build.level),
            "benchmark_level": _iso_points(bench_rebased) if bench_rebased is not None else None,
            "constituents": constituents,
            "rebalances": build.rebalances,
            "metrics": metrics,
            "gaps": {"dropped_dates": build.dropped_dates[:50], "dropped_count": len(build.dropped_dates)},
            "warnings": warnings,
            "methodology": _METHODOLOGY,
            "index_start": build.level.index[0].date().isoformat(),
            "index_end": build.level.index[-1].date().isoformat(),
        }
        return FunctionResult(
            code="CIDX",
            instrument=None,
            data=data,
            metadata={"data_state": "ok", "as_of": last_close, "live": True, "data_mode": "delayed_reference",
                      "method": method, "benchmark": benchmark},
            sources=[PRICE_SOURCE],
            warnings=warnings,
        )

    async def _fetch_close(self, symbol: str, start: datetime, timeout: float) -> pd.Series:
        inst = Instrument(symbol=symbol, asset_class=AssetClass.EQUITY)
        frame = await asyncio.wait_for(
            self.deps.yfinance.fetch(
                DataRequest(kind=DataKind.OHLCV, instrument=inst, start=start, interval="1d", extra={"timeout": timeout})
            ),
            timeout=timeout + 1,
        )
        if frame is None or frame.empty or "close" not in frame.columns:
            return pd.Series(dtype=float)
        days = ci.naive_day_index(frame.index)
        close = pd.Series(frame["close"].astype(float).to_numpy(), index=days)
        # The adapter reports unadjusted closes plus split actions; back-adjust so a split is not a fall.
        has_splits = "splits" in frame.columns
        if has_splits:
            splits = pd.Series(pd.to_numeric(frame["splits"], errors="coerce").to_numpy(), index=days)
            close = ci.split_adjust_closes(close, splits.groupby(level=0).max())
        close = close[~close.index.isna()]
        close = close[~close.index.duplicated(keep="last")]
        close = close.sort_index()
        close.attrs["split_adjusted"] = has_splits
        return close

    async def _fetch_ref(self, symbol: str, timeout: float) -> dict[str, float | None]:
        if self.deps.yfinance is None:
            return {"market_cap": None, "shares_float": None}
        inst = Instrument(symbol=symbol, asset_class=AssetClass.EQUITY)
        try:
            ref = await asyncio.wait_for(
                self.deps.yfinance.fetch(DataRequest(kind=DataKind.REFDATA, instrument=inst, extra={"timeout": timeout})),
                timeout=timeout + 1,
            )
        except Exception:  # noqa: BLE001 - a missing field is reported by the caller, not raised
            return {"market_cap": None, "shares_float": None}
        return {
            "market_cap": _finite(getattr(ref, "market_cap", None)),
            "shares_float": _finite(getattr(ref, "shares_float", None)),
        }


def _finite(value: Any) -> float | None:
    try:
        f = float(value)
    except (TypeError, ValueError):
        return None
    return f if math.isfinite(f) and f > 0 else None
